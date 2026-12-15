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
    private val sigPair = generateEcP256()
    private val revokePair = generateEcP256()
    val maintKey = ByteArray(32) { (it + 0x41).toByte() }
    val scopeKey = ByteArray(32) { (it + 0x61).toByte() }
    val stateMacKey = ByteArray(32) { (it + 0x81).toByte() }
    var counterFloor = 0L
    var lastTitle: String? = null
    var lastSubtitle: String? = null
    var cancelBiometric = false

    private fun generateEcP256() =
      KeyPairGenerator.getInstance("EC")
        .apply { initialize(ECGenParameterSpec("secp256r1")) }
        .generateKeyPair()

    override fun probeBiometry() = BiometryCapability(true, "biometric_strong", true)

    override fun probeKeyProtection() = AndroidKeyProtectionLevel.STRONGBOX

    override fun publicKeys(): ApproverPublicKeys {
      val sigSec1 = OniVaultCrypto.ecPublicKeyToSec1(sigPair.public as ECPublicKey)
      val revokeSec1 = OniVaultCrypto.ecPublicKeyToSec1(revokePair.public as ECPublicKey)
      return ApproverPublicKeys(
        approverKeyId = OniVaultCrypto.approverKeyId(sigSec1),
        sigPublicKeySec1 = sigSec1,
        revokePublicKeySec1 = revokeSec1,
        keyProtection = AndroidKeyProtectionLevel.STRONGBOX
      )
    }

    override fun runWithBiometricPresence(
      title: String,
      subtitle: String,
      onApproved: () -> Unit,
      onError: (String, String) -> Unit
    ) {
      lastTitle = title
      lastSubtitle = subtitle
      if (cancelBiometric) onError("AUTH_CANCELLED", "Cancelled") else onApproved()
    }

    override fun signWithBiometricSigKey(
      title: String,
      subtitle: String,
      prepareMessage: () -> ByteArray,
      onSigned: (SignedHardwareResult) -> Unit,
      onError: (String, String) -> Unit
    ) {
      lastTitle = title
      lastSubtitle = subtitle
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
          keyProtection = AndroidKeyProtectionLevel.STRONGBOX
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
        keyProtection = AndroidKeyProtectionLevel.STRONGBOX
      )
    }

    override fun loadOrCreateMaintKey() = maintKey

    override fun loadOrCreateScopeKey() = scopeKey

    override fun loadOrCreateStateMacKey() = stateMacKey

    override fun loadCounterFloor() = counterFloor

    override fun advanceCounterFloor(counter: Long) {
      if (counter > counterFloor) counterFloor = counter
    }
  }

  private class MockVaultTransport(
    private val brokerIdBytes: ByteArray,
    private val boundCipherBytes: ByteArray,
    private val itemUuid: String,
    private val itemName: String
  ) : VaultCoreTransport {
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
          .put("changedSincePin", false)
      return JSONObject().put("items", JSONArray().put(entry))
    }

    private fun mockVerifySummary(req: JSONObject): JSONObject {
      val names = req.optJSONArray("decrypted_item_names").toStringList()
      val display = names.firstOrNull { it.isNotEmpty() } ?: "unknown"
      val field = JSONObject().put("kind", 0).put("name", "password")
      val item =
        JSONObject()
          .put("vault", 0)
          .put("cipher_id", JSONArray(boundCipherBytes.map { it.toInt() and 0xFF }))
          .put("fields", JSONArray().put(field))
      val descriptor =
        JSONObject()
          .put("broker_id", JSONArray(brokerIdBytes.map { it.toInt() and 0xFF }))
          .put("items", JSONArray().put(item))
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
        .put("created_at", 1_797_000_000L)
        .put("expires_at", 1_797_000_900L)
        .put("descriptor", descriptor)
    }

    override fun callRaw(op: String, reqJson: String): String {
      val req = JSONObject(reqJson)
      val data =
        when (op) {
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
            JSONObject()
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
        stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
        counterFloorProvider = { signer.loadCounterFloor() },
        counterFloorUpdater = { signer.advanceCounterFloor(it) }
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
    assertTrue(signer.lastSubtitle?.contains("482-910") == true)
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
        stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
        counterFloorProvider = { signer.loadCounterFloor() },
        counterFloorUpdater = { signer.advanceCounterFloor(it) }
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
    assertTrue(signer.lastSubtitle?.contains("Cloudflare Prod") == true)
    assertFalse(signer.lastSubtitle?.contains("SPOOFED") == true)
    assertEquals(1L, engine.store.loadState().counter)

    signer.lastSubtitle = null
    var revokeRes: Map<String, Any?>? = null
    engine.signAdminAction(
      AndroidAdminActionRequest(brokerIdHex, "revoke_all", null, useRevokeKey = true),
      onSuccess = { revokeRes = it },
      onError = { code, msg -> fail("Revoke failed: $code $msg") }
    )
    assertEquals(1, revokeRes?.get("keyRole"))
    assertEquals(2L, revokeRes?.get("counter"))
    assertNull(signer.lastSubtitle)

    var authPairRes: Map<String, Any?>? = null
    engine.signAdminAction(
      AndroidAdminActionRequest(brokerIdHex, "authorize_pairing", "sess-1", useRevokeKey = true),
      onSuccess = { authPairRes = it },
      onError = { code, msg -> fail("authorize_pairing failed: $code $msg") }
    )
    assertEquals(0, authPairRes?.get("keyRole"))
    assertTrue(signer.lastSubtitle?.contains("authorize_pairing") == true)

    signer.lastSubtitle = null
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
    assertTrue(signer.lastSubtitle?.contains("Switch Bitwarden server") == true)
  }
}
