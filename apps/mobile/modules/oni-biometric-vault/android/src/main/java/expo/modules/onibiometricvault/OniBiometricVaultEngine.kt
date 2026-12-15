package expo.modules.onibiometricvault

import org.json.JSONObject
import java.io.File
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

internal interface AndroidVaultSigner {
  fun probeBiometry(): BiometryCapability

  fun probeKeyProtection(): AndroidKeyProtectionLevel

  fun publicKeys(): ApproverPublicKeys

  fun runWithBiometricPresence(
    title: String,
    subtitle: String,
    onApproved: () -> Unit,
    onError: (String, String) -> Unit
  )

  fun signWithBiometricSigKey(
    title: String,
    subtitle: String,
    prepareMessage: () -> ByteArray,
    onSigned: (SignedHardwareResult) -> Unit,
    onError: (String, String) -> Unit
  )

  fun signPresenceFreeRevocation(message: ByteArray): SignedHardwareResult

  fun loadOrCreateMaintKey(): ByteArray

  fun loadOrCreateScopeKey(): ByteArray

  fun loadOrCreateStateMacKey(): ByteArray

  fun loadCounterFloor(): Long

  fun advanceCounterFloor(counter: Long)
}

internal data class AndroidResolvedApprovalPreview(
  val broker: PinnedBroker,
  val verified: VerifyDescriptorResponse,
  val hasBoundItems: Boolean,
  val boundItems: List<CatalogItemSummary>,
  val anyBoundItemChanged: Boolean
) {
  fun toJsMap(): Map<String, Any?> =
    mapOf(
      "broker" to broker.toJsMap(),
      "verified" to verified.toJsMap(),
      "hasBoundItems" to hasBoundItems,
      "boundItems" to boundItems.map { it.toJsMap() },
      "anyBoundItemChanged" to anyBoundItemChanged
    )
}

internal data class AndroidSyncVaultRequest(
  val serverUrl: String,
  val authJson: JSONObject,
  val deviceName: String?,
  val collectionPins: Map<String, String>?,
  val itemPins: Map<String, JSONObject>?,
  val extraCaPem: String?,
  val publishToBrokerIdHex: String?,
  val allowLoopbackHttp: Boolean = false
)

internal data class AndroidApproveDescriptorRequest(
  val brokerIdHex: String?,
  val signedDescriptorB64: String,
  val verdict: Int,
  val selectedCipherId: String?,
  val selectedFieldNames: List<String>?,
  val acknowledgeChanged: Boolean,
  val allowDevTag: Boolean = false
)

internal data class AndroidAdminActionRequest(
  val brokerIdHex: String?,
  val action: String,
  val targetId: String?,
  val useRevokeKey: Boolean
)

/**
 * Coordinates Keystore-HMAC-authenticated broker pinning, JNI `liboni_vault_core.so` Bitwarden
 * decryption + HPKE sealing, persistent monotonic counters, and StrongBox/TEE BiometricPrompt
 * WYSIWYS signing. Plaintext Bitwarden keys and secret values never cross into JS.
 */
internal class OniBiometricVaultEngine(
  val signer: AndroidVaultSigner,
  val client: OniVaultCoreClient = OniVaultCoreClient(),
  val store: OniVaultStateStore
) {
  companion object {
    const val APPROVER_VERSION = "0.2.0"
    const val MAX_SUBTITLE_CHARS = 150

    private val REVOKE_KEY_ALLOWED_ACTIONS = setOf(
      "revoke_all",
      "revoke_grant",
      "freeze_item"
    )
    private val ALL_ALLOWED_ADMIN_ACTIONS = setOf(
      "revoke_all",
      "revoke_grant",
      "freeze_item",
      "clear_unattended_suspension",
      "authorize_pairing",
      "revoke_approver",
      "add_honey_item"
    )
    private val ED25519_SPKI_PREFIX = byteArrayOf(
      0x30, 0x2A, 0x30, 0x05, 0x06, 0x03, 0x2B, 0x65, 0x70, 0x03, 0x21, 0x00
    )

    fun create(stateDir: File, signer: AndroidVaultSigner): OniBiometricVaultEngine {
      val store =
        OniVaultStateStore(
          stateDir = stateDir,
          stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
          counterFloorProvider = { signer.loadCounterFloor() },
          counterFloorUpdater = { signer.advanceCounterFloor(it) }
        )
      return OniBiometricVaultEngine(signer = signer, client = OniVaultCoreClient(), store = store)
    }
  }

  private val syncCoordinator = OniVaultSyncCoordinator(signer, client, store)

  private fun nowUnixSecs(): Long = (System.currentTimeMillis() / 1000L).coerceAtLeast(0L)

  fun verifyBrokerEd25519(
    brokerPkB64Url: String,
    domainTag: String,
    payloadB64Url: String,
    sigB64Url: String
  ): Boolean =
    try {
      val pkBytes = OniVaultCrypto.base64UrlDecode(brokerPkB64Url)
      val payload = OniVaultCrypto.base64UrlDecode(payloadB64Url)
      val sig = OniVaultCrypto.base64UrlDecode(sigB64Url)
      if (pkBytes.size != 32 || sig.size != 64) {
        false
      } else {
        val spki = ByteArray(ED25519_SPKI_PREFIX.size + 32)
        System.arraycopy(ED25519_SPKI_PREFIX, 0, spki, 0, ED25519_SPKI_PREFIX.size)
        System.arraycopy(pkBytes, 0, spki, ED25519_SPKI_PREFIX.size, 32)
        val pubKey = KeyFactory.getInstance("Ed25519").generatePublic(X509EncodedKeySpec(spki))
        val verifier = Signature.getInstance("Ed25519")
        verifier.initVerify(pubKey)
        verifier.update(domainTag.toByteArray(Charsets.UTF_8))
        verifier.update(0x00.toByte())
        verifier.update(payload)
        verifier.verify(sig)
      }
    } catch (_: GeneralSecurityException) {
      false
    } catch (_: IllegalArgumentException) {
      false
    }

  fun probe(includePublicKeys: Boolean = true): Map<String, Any?> {
    val bio = signer.probeBiometry()
    val protection = runCatching { signer.probeKeyProtection() }.getOrNull()
    val state = store.loadState()
    val sealedScope = store.loadSealedScopeB64()
    val scopeCount = countScopeItemsSafe(sealedScope)
    val pub = if (includePublicKeys) runCatching { signer.publicKeys() }.getOrNull() else null
    val sortedBrokers = state.pinnedBrokers.values.sortedByDescending { it.pairedAt }
    return mapOf(
      "version" to APPROVER_VERSION,
      "abiVersion" to OniVaultCoreClient.ABI_VERSION,
      "vaultCoreLinked" to true,
      "available" to bio.available,
      "biometryType" to bio.biometryType,
      "secureEnclave" to bio.secureEnclave,
      "keyProtection" to protection?.wireValue,
      "approverKeyIdB64" to pub?.let { OniVaultCrypto.base64UrlEncode(it.approverKeyId) },
      "sigPkSec1B64" to pub?.let { OniVaultCrypto.base64UrlEncode(it.sigPublicKeySec1) },
      "revokePkSec1B64" to pub?.let { OniVaultCrypto.base64UrlEncode(it.revokePublicKeySec1) },
      "pinnedBrokers" to sortedBrokers.map { it.toJsMap() },
      "hasSyncedScope" to !sealedScope.isNullOrEmpty(),
      "scopeItemCount" to scopeCount,
      "serverUrl" to state.serverUrl,
      "lastSyncedAt" to state.lastSyncedAt
    )
  }

  private fun countScopeItemsSafe(sealedScope: String?): Int {
    if (sealedScope.isNullOrEmpty()) return 0
    return runCatching {
      val kScope = signer.loadOrCreateScopeKey()
      client.listScopeItems(OniVaultCrypto.base64UrlEncode(kScope), sealedScope).size
    }.getOrDefault(0)
  }

  fun listScopeItems(): List<CatalogItemSummary> {
    val sealedScope = store.loadSealedScopeB64()
    if (sealedScope.isNullOrEmpty()) return emptyList()
    val kScope = signer.loadOrCreateScopeKey()
    return client.listScopeItems(OniVaultCrypto.base64UrlEncode(kScope), sealedScope)
  }

  fun pairBroker(
    uri: String,
    deviceLabel: String?,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
    val parsed = client.parsePairUri(uri)
    val challengeB64 = parsed.challengeB64
    if (challengeB64.isNullOrEmpty()) {
      onError("MISSING_CHALLENGE", "Pairing URI is missing required 'challenge' nonce.")
      return
    }
    val keys = signer.publicKeys()
    val resolvedLabel = deviceLabel?.trim().takeUnless { it.isNullOrEmpty() } ?: "Android Approver"
    val signedAt = nowUnixSecs()
    val prepared =
      client.preparePairing(
        PreparePairingParams(
          brokerIdHex = parsed.brokerIdHex,
          brokerEd25519PkB64 = parsed.brokerEd25519PkB64,
          brokerKemPkB64 = parsed.brokerKemPkB64,
          challengeB64 = challengeB64,
          apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
          sigPkSec1B64 = OniVaultCrypto.base64UrlEncode(keys.sigPublicKeySec1),
          revokePkSec1B64 = OniVaultCrypto.base64UrlEncode(keys.revokePublicKeySec1),
          deviceLabel = resolvedLabel,
          signedAt = signedAt
        )
      )
    val signingMessage = OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
    val subtitle = "Pair Onicode Broker ${parsed.brokerIdHex.take(8)} (SAS ${prepared.pairingSas})"
    signer.signWithBiometricSigKey(
      title = "Pair Onicode Broker",
      subtitle = subtitle.take(MAX_SUBTITLE_CHARS),
      prepareMessage = { signingMessage },
      onSigned = { signed ->
        val registrationB64 =
          client.assemblePairing(
            payloadCborB64 = prepared.payloadCborB64,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS)
          )
        val pinned =
          PinnedBroker(
            brokerIdHex = parsed.brokerIdHex,
            brokerEd25519PkB64 = parsed.brokerEd25519PkB64,
            brokerKemPkB64 = parsed.brokerKemPkB64,
            mode = parsed.mode ?: "managed",
            pairedAt = signedAt
          )
        store.pinBroker(pinned, makeActive = false)
        onSuccess(
          mapOf(
            "brokerIdHex" to pinned.brokerIdHex,
            "brokerEd25519PkB64" to pinned.brokerEd25519PkB64,
            "brokerKemPkB64" to pinned.brokerKemPkB64,
            "mode" to pinned.mode,
            "pairingSas" to prepared.pairingSas,
            "signedRegistrationB64" to registrationB64,
            "approverKeyIdB64" to OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
            "sigPkSec1B64" to OniVaultCrypto.base64UrlEncode(keys.sigPublicKeySec1),
            "revokePkSec1B64" to OniVaultCrypto.base64UrlEncode(keys.revokePublicKeySec1)
          )
        )
      },
      onError = onError
    )
  }

  fun unpinBroker(
    brokerIdHex: String,
    onSuccess: (Boolean) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val normalized = brokerIdHex.trim().lowercase()
    val broker = store.resolvePinnedBroker(normalized, requireExplicitWhenMultiple = true)
    if (broker == null) {
      onError("BROKER_NOT_PINNED", "Broker '$normalized' is not pinned on this device.")
      return
    }
    signer.runWithBiometricPresence(
      title = "Remove Pinned Broker",
      subtitle = "Remove pinned Onicode Broker ${broker.brokerIdHex.take(8)}",
      onApproved = {
        store.unpinBroker(broker.brokerIdHex)
        onSuccess(true)
      },
      onError = onError
    )
  }

  fun setScopePins(
    collectionPins: Map<String, String>?,
    itemPins: Map<String, JSONObject>?,
    onSuccess: (Map<String, Any>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    val colCount = collectionPins?.size ?: 0
    val itemCount = itemPins?.size ?: 0
    signer.runWithBiometricPresence(
      title = "Update Bitwarden Scope",
      subtitle = "Update Bitwarden scope pins ($colCount collections, $itemCount items)",
      onApproved = {
        val updated =
          store.mutateState { state ->
            val next =
              state.copy(
                collectionPins = collectionPins ?: state.collectionPins,
                itemPins = itemPins ?: state.itemPins,
                pinsRevision = state.pinsRevision + 1L
              )
            next to next
          }
        onSuccess(
          mapOf(
            "pinsRevision" to updated.pinsRevision,
            "collectionCount" to updated.collectionPins.size,
            "itemCount" to updated.itemPins.size
          )
        )
      },
      onError = onError
    )
  }

  fun syncVault(
    req: AndroidSyncVaultRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    syncCoordinator.syncVault(req, onSuccess, onError)
  }

  fun previewDescriptor(
    brokerIdHex: String?,
    signedDescriptorB64: String,
    selectedCipherId: String?,
    allowDevTag: Boolean = false
  ): AndroidResolvedApprovalPreview {
    val broker =
      store.resolvePinnedBroker(brokerIdHex, requireExplicitWhenMultiple = true)
        ?: throw MobileVaultEngineException(
          "BROKER_NOT_PINNED",
          "Broker '${brokerIdHex ?: ""}' is not pinned on this device."
        )
    val initial =
      client.verifyAndSummarize(
        brokerEd25519PkB64 = broker.brokerEd25519PkB64,
        signedDescriptorB64 = signedDescriptorB64,
        decryptedItemNames = emptyList(),
        allowDevTag = allowDevTag
      )
    if (initial.descriptor.brokerIdHex != broker.brokerIdHex) {
      val actual = initial.descriptor.brokerIdHex
      throw MobileVaultEngineException(
        "BROKER_ID_MISMATCH",
        "Descriptor broker_id '$actual' does not match pinned broker '${broker.brokerIdHex}'."
      )
    }

    val scopeItems = runCatching { listScopeItems() }.getOrDefault(emptyList())
    val (decryptedNames, boundItems, hasBoundItems) =
      resolveBoundItems(initial.descriptor.items, scopeItems, selectedCipherId)

    val resolved =
      client.verifyAndSummarize(
        brokerEd25519PkB64 = broker.brokerEd25519PkB64,
        signedDescriptorB64 = signedDescriptorB64,
        decryptedItemNames = decryptedNames,
        allowDevTag = allowDevTag
      )
    return AndroidResolvedApprovalPreview(
      broker = broker,
      verified = resolved,
      hasBoundItems = hasBoundItems,
      boundItems = boundItems,
      anyBoundItemChanged = boundItems.any { it.changedSincePin }
    )
  }

  private fun resolveBoundItems(
    descriptorItems: List<DescriptorItemReq>,
    scopeItems: List<CatalogItemSummary>,
    selectedCipherId: String?
  ): Triple<List<String>, List<CatalogItemSummary>, Boolean> {
    val decryptedNames = mutableListOf<String>()
    val boundItems = mutableListOf<CatalogItemSummary>()
    var hasBoundItems = false
    val trimmedSel = selectedCipherId?.trim()

    for (itemReq in descriptorItems) {
      val boundUuid = itemReq.boundCipherUuid
      if (boundUuid != null) {
        hasBoundItems = true
        if (!trimmedSel.isNullOrEmpty() && !trimmedSel.equals(boundUuid, ignoreCase = true)) {
          throw MobileVaultEngineException(
            "BOUND_CIPHER_MISMATCH",
            "Selected cipher '$trimmedSel' conflicts with descriptor-bound cipher '$boundUuid'."
          )
        }
        val matched = scopeItems.firstOrNull { it.itemId.equals(boundUuid, ignoreCase = true) }
        if (matched != null) {
          decryptedNames.add(matched.name)
          boundItems.add(matched)
        } else {
          decryptedNames.add("")
        }
      } else if (!trimmedSel.isNullOrEmpty()) {
        val matched = scopeItems.firstOrNull { it.itemId.equals(trimmedSel, ignoreCase = true) }
        decryptedNames.add(matched?.name ?: "")
      } else {
        decryptedNames.add("")
      }
    }
    return Triple(decryptedNames, boundItems, hasBoundItems)
  }

  fun approveDescriptor(
    req: AndroidApproveDescriptorRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    validateApproveRequest(req)
    store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
    val preview =
      previewDescriptor(
        brokerIdHex = req.brokerIdHex,
        signedDescriptorB64 = req.signedDescriptorB64,
        selectedCipherId = req.selectedCipherId,
        allowDevTag = req.allowDevTag
      )
    val descriptorFields = validateBoundFields(preview, req.selectedFieldNames)
    val (sealedScope, kScope) = loadScopeMaterialForVerdict(req.verdict, preview)
    val subtitle =
      buildApprovalSubtitle(req.verdict, preview.verified, descriptorFields, req.selectedFieldNames)
    val keys = signer.publicKeys()

    var preparedApproval: ApproveFromScopeFfiResponse? = null
    signer.signWithBiometricSigKey(
      title = if (req.verdict == 0) "Decline Secret Access" else "Approve Secret Access",
      subtitle = subtitle,
      prepareMessage = {
        val counter = store.nextCounter()
        val signedAt = nowUnixSecs()
        val prepared =
          client.approveFromScope(
            ApproveFromScopeParams(
              brokerEd25519PkB64 = preview.broker.brokerEd25519PkB64,
              signedDescriptorB64 = req.signedDescriptorB64,
              allowDevTag = req.allowDevTag,
              kScopeB64 = OniVaultCrypto.base64UrlEncode(kScope),
              sealedScopeB64 = sealedScope,
              apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
              counter = counter,
              signedAt = signedAt,
              verdict = req.verdict,
              selectedCipherId = if (preview.hasBoundItems) null else req.selectedCipherId,
              selectedFieldNames = req.selectedFieldNames,
              acknowledgeChanged = req.acknowledgeChanged
            )
          )
        preparedApproval = prepared
        OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
      },
      onSigned = { signed ->
        val prepared =
          preparedApproval
            ?: throw MobileVaultEngineException("INTERNAL", "Missing prepared decision")
        val signedDecisionB64 =
          client.assembleSignedDecision(
            decisionCborB64 = prepared.decisionCborB64,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS),
            sealedValuesCborB64 = prepared.sealedValuesCborB64
          )
        onSuccess(
          mapOf(
            "verdict" to req.verdict,
            "descHashHex" to prepared.descHashHex,
            "signedDecisionB64" to signedDecisionB64,
            "resolvedItemName" to prepared.resolvedItemName,
            "resolvedFieldNames" to prepared.resolvedFieldNames,
            "compactReason" to prepared.compactReason,
            "brokerMode" to prepared.brokerMode,
            "keyProtection" to signed.keyProtection.wireValue
          )
        )
      },
      onError = onError
    )
  }

  private fun validateApproveRequest(req: AndroidApproveDescriptorRequest) {
    if (req.verdict != 0 && req.verdict != 1) {
      throw MobileVaultEngineException(
        "INVALID_VERDICT",
        "Invalid verdict ${req.verdict} (expected 0=Decline or 1=Approve)."
      )
    }
  }

  private fun validateBoundFields(
    preview: AndroidResolvedApprovalPreview,
    selectedFieldNames: List<String>?
  ): List<String> {
    val descriptorFields =
      preview.verified.descriptor.items
        .flatMap { it.fields.map { f -> f.name } }
        .filter { it.isNotEmpty() }
    if (!selectedFieldNames.isNullOrEmpty() && descriptorFields.isNotEmpty()) {
      val boundSet = descriptorFields.map { it.lowercase() }.toSet()
      val disallowed = selectedFieldNames.filter { !boundSet.contains(it.lowercase()) }
      if (disallowed.isNotEmpty()) {
        throw MobileVaultEngineException(
          "BOUND_FIELD_MISMATCH",
          "Selected fields $selectedFieldNames conflict with bound fields $descriptorFields."
        )
      }
    }
    return descriptorFields
  }

  private fun loadScopeMaterialForVerdict(
    verdict: Int,
    preview: AndroidResolvedApprovalPreview
  ): Pair<String, ByteArray> {
    if (verdict == 0) return "" to ByteArray(32)
    val scope = store.loadSealedScopeB64()
    if (scope.isNullOrEmpty()) {
      throw MobileVaultEngineException(
        "MISSING_VAULT_SCOPE",
        "No synced Bitwarden vault scope found on this device. Sync Bitwarden first."
      )
    }
    for (itemReq in preview.verified.descriptor.items) {
      val boundUuid = itemReq.boundCipherUuid ?: continue
      val present = preview.boundItems.any { it.itemId.equals(boundUuid, ignoreCase = true) }
      if (!present) {
        throw MobileVaultEngineException(
          "BOUND_ITEM_NOT_IN_SCOPE",
          "Descriptor-bound Bitwarden item '$boundUuid' is not present in the local approved scope."
        )
      }
    }
    return scope to signer.loadOrCreateScopeKey()
  }

  private fun buildApprovalSubtitle(
    verdict: Int,
    verified: VerifyDescriptorResponse,
    descriptorFields: List<String>,
    selectedFieldNames: List<String>?
  ): String {
    if (verdict == 0) {
      val hosts =
        if (verified.verifiedHosts.isEmpty()) {
          "broker request"
        } else {
          verified.verifiedHosts.joinToString(", ")
        }
      return "Decline secret request for $hosts".take(MAX_SUBTITLE_CHARS)
    }
    val base =
      if (verified.compactReason.isNotEmpty()) {
        verified.compactReason
      } else {
        "Approve secret lease for ${verified.verifiedHosts.joinToString(", ")}"
      }
    return if (!selectedFieldNames.isNullOrEmpty() && descriptorFields.isEmpty()) {
      val fieldList =
        selectedFieldNames.joinToString(",") { OniVaultCrypto.sanitizePromptFragment(it, 24) }
      "$base [$fieldList]".take(MAX_SUBTITLE_CHARS)
    } else {
      base.take(MAX_SUBTITLE_CHARS)
    }
  }

  fun signAdminAction(
    req: AndroidAdminActionRequest,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    if (!ALL_ALLOWED_ADMIN_ACTIONS.contains(req.action)) {
      throw MobileVaultEngineException(
        "INVALID_ADMIN_ACTION",
        "Unsupported action '${req.action}'."
      )
    }
    store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
    val broker =
      store.resolvePinnedBroker(req.brokerIdHex, requireExplicitWhenMultiple = true)
        ?: throw MobileVaultEngineException(
          "BROKER_NOT_PINNED",
          "Broker '${req.brokerIdHex ?: ""}' is not pinned on this device."
        )
    val useRevokeKey = req.useRevokeKey && REVOKE_KEY_ALLOWED_ACTIONS.contains(req.action)
    val keyRole = if (useRevokeKey) 1 else 0
    val keys = signer.publicKeys()

    if (useRevokeKey) {
      signRevokeAdminAction(broker, keys, req, onSuccess)
      return
    }

    val safeTarget =
      req.targetId
        ?.let { OniVaultCrypto.sanitizePromptFragment(it) }
        ?.takeIf { it.isNotEmpty() }
        ?.let { " ($it)" }
        ?: ""
    val subtitle = "Authorize Onicode Broker action: ${req.action}$safeTarget"
    var preparedPayload: PreparePayloadResponse? = null
    var allocatedCounter = 0L
    signer.signWithBiometricSigKey(
      title = "Authorize Broker Action",
      subtitle = subtitle.take(MAX_SUBTITLE_CHARS),
      prepareMessage = {
        allocatedCounter = store.nextCounter()
        val prepared =
          client.prepareAdminAction(
            PrepareAdminActionParams(
              brokerIdHex = broker.brokerIdHex,
              apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
              counter = allocatedCounter,
              signedAt = nowUnixSecs(),
              action = req.action,
              targetId = req.targetId
            )
          )
        preparedPayload = prepared
        OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
      },
      onSigned = { signed ->
        val payloadCbor = preparedPayload?.payloadCborB64 ?: ""
        val envelope =
          client.assembleAdminAction(
            payloadCborB64 = payloadCbor,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS),
            keyRole = keyRole
          )
        onSuccess(buildEnvelopeMap(broker.brokerIdHex, envelope, allocatedCounter, keyRole))
      },
      onError = onError
    )
  }

  fun createOvernightPass(
    brokerIdHex: String?,
    maxSecs: Long,
    onSuccess: (Map<String, Any?>) -> Unit,
    onError: (String, String) -> Unit
  ) {
    if (maxSecs < 60L || maxSecs > 24L * 3600L) {
      throw MobileVaultEngineException(
        "INVALID_DURATION",
        "Overnight pass duration must be between 60 and 86400 seconds (got $maxSecs)."
      )
    }
    store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
    val broker =
      store.resolvePinnedBroker(brokerIdHex, requireExplicitWhenMultiple = true)
        ?: throw MobileVaultEngineException(
          "BROKER_NOT_PINNED",
          "Broker '${brokerIdHex ?: ""}' is not pinned on this device."
        )
    val label = OniVaultCrypto.formatPassDuration(maxSecs)
    val keys = signer.publicKeys()
    var preparedPayload: PreparePayloadResponse? = null
    var allocatedCounter = 0L
    signer.signWithBiometricSigKey(
      title = "Create Overnight Pass",
      subtitle = "Create $label Onicode Broker Overnight Pass".take(MAX_SUBTITLE_CHARS),
      prepareMessage = {
        allocatedCounter = store.nextCounter()
        val prepared =
          client.prepareOvernightPass(
            brokerIdHex = broker.brokerIdHex,
            apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
            counter = allocatedCounter,
            signedAt = nowUnixSecs(),
            maxSecs = maxSecs
          )
        preparedPayload = prepared
        OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
      },
      onSigned = { signed ->
        val payloadCbor = preparedPayload?.payloadCborB64 ?: ""
        val envelope =
          client.assembleOvernightPass(
            payloadCborB64 = payloadCbor,
            ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS)
          )
        onSuccess(buildEnvelopeMap(broker.brokerIdHex, envelope, allocatedCounter, 0))
      },
      onError = onError
    )
  }

  private fun signRevokeAdminAction(
    broker: PinnedBroker,
    keys: ApproverPublicKeys,
    req: AndroidAdminActionRequest,
    onSuccess: (Map<String, Any?>) -> Unit
  ) {
    val counter = store.nextCounter()
    val prepared =
      client.prepareAdminAction(
        PrepareAdminActionParams(
          brokerIdHex = broker.brokerIdHex,
          apprKeyIdB64 = OniVaultCrypto.base64UrlEncode(keys.approverKeyId),
          counter = counter,
          signedAt = nowUnixSecs(),
          action = req.action,
          targetId = req.targetId
        )
      )
    val msg = OniVaultCrypto.base64UrlDecode(prepared.signingMessageB64)
    val signed = signer.signPresenceFreeRevocation(msg)
    val envelope =
      client.assembleAdminAction(
        payloadCborB64 = prepared.payloadCborB64,
        ecdsaSigRawLowSB64 = OniVaultCrypto.base64UrlEncode(signed.signatureRawLowS),
        keyRole = 1
      )
    onSuccess(buildEnvelopeMap(broker.brokerIdHex, envelope, counter, 1))
  }

  private fun buildEnvelopeMap(
    brokerIdHex: String,
    signedCborB64: String,
    counter: Long,
    keyRole: Int
  ): Map<String, Any> =
    mapOf(
      "brokerIdHex" to brokerIdHex,
      "signedCborB64" to signedCborB64,
      "counter" to counter,
      "keyRole" to keyRole
    )
}
